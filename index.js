import express from 'express'
const app = express()
const port = process.env.PORT || 5000


app.get('/', (req, res) => {
  res.send('PizzaHub!')
})

app.listen(port, () => {
  console.log(`PizzaHub app listening on port ${port}`)
})